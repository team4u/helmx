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
  isImeComposingEvent,
  Kbd,
  LoadingState,
  SearchBox,
  Tooltip,
  useArrowItemNavigation,
  useContextMenuTrigger,
  usePersistedState,
} from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isModEnter } from '../lib/keyboard-modifiers.js'
import { useAuthConnection, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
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
  type OverviewGroupBy,
  type SidebarOverviewDescendantsSlice,
} from '../overview/overview-model.js'
import { hasConversationRowActions } from '../overview/conversation-item-model.js'
import {
  ConversationBatchCheckbox,
  ConversationItemHeadMeta,
  ConversationUpdatedTime,
  ConversationViewActionsMenu,
} from '../ui/ConversationItemPrimitives.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'
import { ConversationBatchBar } from './ConversationBatchBar.js'
import { ElapsedTimer } from './ElapsedTimer.js'
import { NewTopicButton } from './NewTopicButton.js'
import {
  SIDEBAR_WORKING_SET_ROVING_SELECTOR,
  SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR,
  SIDEBAR_WORKING_SET_ROW_SELECTOR,
  handleSidebarNavKeys,
} from './sidebar-keyboard.js'
import {
  activeConversationIdsOf,
  buildAgentStandings,
  buildNewTopicCandidates,
  getConversationPresence,
  isPinnedOpenClickEvent,
  isSplitOpenClickEvent,
  openAgentStandby,
  presenceNavClassSuffix,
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
  selectable: boolean
  selectConversationId: number
  openConversationId: number
  onToggleSelect: (id: number) => void
  onOpenConversation: (id: number, opts?: { pinned?: boolean }) => void
  onOpenSplit: (id: number) => void
}) {
  const {
    batchMode,
    selectable,
    selectConversationId,
    openConversationId,
    onToggleSelect,
    onOpenConversation,
    onOpenSplit,
  } = options

  const activate = (e: MouseEvent): void => {
    if (batchMode) {
      e.stopPropagation()
      if (selectable) onToggleSelect(selectConversationId)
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
  const openPinned = (): void => {
    if (!batchMode) onOpenConversation(openConversationId, { pinned: true })
  }

  return {
    rowHandlers: {
      onClick: (e: MouseEvent<HTMLDivElement>) => {
        if (batchMode) {
          e.stopPropagation()
          if (!shouldSkipNavRowClick(e.target, e.currentTarget) && selectable) {
            onToggleSelect(selectConversationId)
          }
          return
        }
        if (shouldSkipNavRowClick(e.target, e.currentTarget)) return
        activate(e)
      },
      onDoubleClick: (e: MouseEvent<HTMLDivElement>) => {
        if (!batchMode && !shouldSkipNavRowClick(e.target, e.currentTarget)) openPinned()
      },
      onMouseDown: (e: MouseEvent<HTMLDivElement>) => {
        if (!batchMode && e.button === 1 && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
          e.preventDefault()
        }
      },
      onAuxClick: (e: MouseEvent<HTMLDivElement>) => {
        if (!batchMode && e.button === 1 && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
          e.preventDefault()
          openPinned()
        }
      },
    },
    buttonHandlers: {
      onClick: activate,
      onDoubleClick: openPinned,
      onMouseDown: (e: MouseEvent<HTMLButtonElement>) => {
        if (!batchMode && e.button === 1) e.preventDefault()
      },
      onAuxClick: (e: MouseEvent<HTMLButtonElement>) => {
        if (!batchMode && e.button === 1) {
          e.preventDefault()
          openPinned()
        }
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (batchMode || !isModEnter(e)) return
        e.preventDefault()
        e.stopPropagation()
        onOpenSplit(openConversationId)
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
  onOpenConversation: (conversationId: number, opts?: { pinned?: boolean }) => void
  onOpenSplit: (conversationId: number) => void
  onToggleExpanded: (rootConversationId: number) => void
  onToggleSelect: (conversationId: number) => void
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
    onOpenConversation,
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

    const leadingParts: ReactNode[] = []
    if (!hideProfileMeta && card.profileLabel !== '') {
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

    if (card.bucket === 'needs_attention') {
      if (card.hasWaiting) {
        leadingParts.push(
          <ElapsedTimer
            key="attention"
            since={waitingSince}
            prefixLabel={t('shell.overview.waitingForYou')}
            className="sidebar-overview-meta-warn tabular-nums"
          />,
        )
      } else if (card.hasError) {
        const errLabel = errorText ? `${t('shell.overview.hasError')} · ${errorText}` : t('shell.overview.hasError')
        leadingParts.push(
          <span key="attention" className="sidebar-overview-meta-err" title={errLabel}>
            {errLabel}
          </span>,
        )
      }
    } else if (card.bucket === 'running') {
      pushRemoteNode()
      if (card.summaryText !== '' && (card.directDescendants.length === 0 || card.root.status === 'working')) {
        trailingParts.push(
          <span key="summary" className="sidebar-overview-meta-summary" title={card.summaryText}>
            {card.summaryText}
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
    }

    const hasMetaContent = leadingParts.length > 0 || runningNode !== null || trailingParts.length > 0
    const showDescendantToggle = card.directDescendants.length > 0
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
      selectable,
      selectConversationId: card.root.id,
      openConversationId: primaryTargetId,
      onToggleSelect,
      onOpenConversation,
      onOpenSplit,
    })
    const hasActions = hasConversationRowActions({
      conversation: card.root,
      enableDelete: true,
      prependItemsCount: 1,
    })
    const contextMenu = useContextMenuTrigger({
      returnFocusSelector: '.nav-open',
      disabled: batchMode || !hasActions,
    })

    return (
      <div className="sidebar-overview-tree">
        <div
          className={`nav-item sidebar-overview-item sidebar-overview-item-${card.bucket}${presenceNavClassSuffix(rootPresence)}${isBranchActive ? ' sidebar-overview-item-branch' : ''}${batchMode ? ' is-batch-mode' : ''}${selected ? ' is-selected' : ''}`}
          {...rowHandlers}
          {...contextMenu.triggerProps}
        >
          <div className="sidebar-overview-head">
            {batchMode && (
              <ConversationBatchCheckbox
                className="sidebar-batch-check"
                checkboxClassName="sidebar-batch-checkbox"
                conversationId={card.root.id}
                titleText={titleText}
                selectable={selectable}
                selected={selected}
                onToggleSelect={onToggleSelect}
              />
            )}
            <button
              type="button"
              className="nav-item-main nav-open sidebar-overview-open"
              {...buttonHandlers}
              aria-current={!batchMode && rootPresence.active ? 'page' : undefined}
              aria-pressed={batchMode ? selected : undefined}
              aria-label={batchMode ? batchToggleLabel(titleText, t) : undefined}
              disabled={batchMode && !selectable}
              title={titleText}
            >
              <span className="nav-item-label">{titleText}</span>
            </button>
            <ConversationItemHeadMeta
              className="nav-item-meta sidebar-overview-head-meta"
              actionsOnlyClassName="sidebar-overview-head-meta-actions-only"
              statusSlotClassName="sidebar-status-slot"
              actionsClassName="nav-item-row-actions"
              leading={rootPresence.paneTag !== null ? <SidebarPaneTag paneTag={rootPresence.paneTag} /> : undefined}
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

          {(hasMetaContent || showDescendantToggle) && (
            <div className="sidebar-overview-meta">
              <div className="sidebar-overview-meta-text">
                {interleaveMetaSeparators(leadingParts, 'sep')}
                {runningNode}
                {runningNode === null && leadingParts.length > 0 && trailingParts.length > 0 && (
                  <span className="sidebar-overview-meta-sep" aria-hidden="true">
                    ·
                  </span>
                )}
                {interleaveMetaSeparators(trailingParts, 'trail-sep')}
              </div>
              {!showDescendantToggle && (card.bucket === 'quiet' || card.bucket === 'unread_done') && (
                <ConversationUpdatedTime updatedAt={card.root.updatedAt} />
              )}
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
            </div>
          )}
        </div>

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
                onOpenConversation={onOpenConversation}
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
    prev.onOpenConversation === next.onOpenConversation &&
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
  onOpenConversation: (conversationId: number, opts?: { pinned?: boolean }) => void
  onOpenSplit: (conversationId: number) => void
  onToggleSelect: (conversationId: number) => void
}

const SidebarWorkingSetDescendantRow = memo(
  function SidebarWorkingSetDescendantRow({
    descendant,
    store,
    viewedConversationIds,
    batchMode,
    selectable,
    rootConversationId,
    onOpenConversation,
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
      selectable,
      selectConversationId: rootConversationId,
      openConversationId: descendant.conv.id,
      onToggleSelect,
      onOpenConversation,
      onOpenSplit,
    })
    const hasActions = hasConversationRowActions({
      conversation: descendant.conv,
      enableDelete: true,
      prependItemsCount: 1,
    })
    const contextMenu = useContextMenuTrigger({
      returnFocusSelector: '.nav-open',
      disabled: batchMode || !hasActions,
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

    return (
      <div
        className={`nav-item nav-item-sub sidebar-overview-descendant${presenceNavClassSuffix(presence)}`}
        {...rowHandlers}
        {...contextMenu.triggerProps}
      >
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
        <ConversationItemHeadMeta
          className="nav-item-meta sidebar-overview-head-meta"
          actionsOnlyClassName="sidebar-overview-head-meta-actions-only"
          statusSlotClassName="sidebar-status-slot"
          actionsClassName="nav-item-row-actions"
          leading={descLeading}
          status={status}
          actions={
            batchMode ? null : (
              <ConversationViewActionsMenu
                conversation={descendant.conv}
                targetConversationId={descendant.conv.id}
                onOpenSplit={onOpenSplit}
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
    prev.onOpenConversation === next.onOpenConversation &&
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
  const sectionIdPrefix = useId()

  const {
    containerRef: rovingContainerRef,
    onKeyDown: onArrowKeyDown,
    onFocusCapture: onRovingFocusCapture,
  } = useArrowItemNavigation({
    itemSelector: SIDEBAR_WORKING_SET_ROVING_SELECTOR,
    orientation: 'vertical',
    roving: true,
    rowSelector: SIDEBAR_WORKING_SET_ROW_SELECTOR,
    rowActionSelector: SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR,
  })

  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [groupBy, setGroupBy] = useState<OverviewGroupBy>(() => loadSidebarGroupBy())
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

  const handleSelectGroupBy = useCallback((next: OverviewGroupBy): void => {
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
  const allCards = useMemo(
    () =>
      buildOverviewCards({
        conversations: store.conversations,
        background,
        profiles: store.profiles,
        plugins: store.plugins,
        viewedConversationIds,
        t,
      }),
    [store.conversations, background, store.profiles, store.plugins, viewedConversationIds, t],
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
      openTarget(
        { kind: 'conversation', conversationId },
        opts?.pinned ? { tabMode: 'pinned' } : undefined,
      )
      onNavigate?.()
    },
    [openTarget, onNavigate],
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

  const dataReady = store.conversations.length > 0 || (assetsLoaded && sseConnected)
  const groupByOptions: ReadonlyArray<{ value: OverviewGroupBy; label: string; icon: string }> = [
    { value: 'status', label: t('shell.overview.groupByStatus'), icon: 'activity' },
    { value: 'profile', label: t('shell.overview.groupByProfile'), icon: 'bot' },
    { value: 'node', label: t('shell.overview.groupByNode'), icon: 'server' },
  ]
  const currentGroupLabel =
    groupByOptions.find((option) => option.value === groupBy)?.label ?? t('shell.overview.groupByStatus')
  const showListControls = workingSet.totalRootCount > 0 || archivedCount > 0 || filterOpen || batch.batchMode || cardGroups.length > 0
  const hasVisibleMatchedCards = cardGroups.some((group) => group.cards.length > 0)
  const showOverview = () => {
    const params = {
      ...(workingSet.searchActive ? { q: normalizedQuery } : {}),
      ...(groupBy !== 'status' ? { group: groupBy } : {}),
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
      <div className="sidebar-topic-actions">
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
      </div>
      {showListControls && (
        <div className="sidebar-group-header sidebar-working-set-header">
          <DropdownMenu open={groupMenuOpen} onOpenChange={setGroupMenuOpen}>
            <Tooltip content={t('shell.overview.groupByLabel')} side="top">
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="sidebar-group-by-btn"
                  aria-label={`${t('shell.overview.groupByLabel')}: ${currentGroupLabel}`}
                  aria-haspopup="menu"
                  aria-expanded={groupMenuOpen}
                >
                  <span className="sidebar-group-by-label">{currentGroupLabel}</span>
                  <HelmxIcon name="chevrons-up-down" size={12} className="sidebar-group-by-chevron" />
                </button>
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
          <div className="sidebar-group-header-actions">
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
                disabled={batch.deleting || batch.archiving}
                onClick={batch.toggleBatchMode}
              />
            </Tooltip>
          </div>
        </div>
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
        <ConversationBatchBar
          className="sidebar-batch-bar"
          batch={batch}
          exitTitle={t('shell.agents.exitBulk')}
        />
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
        <div
          ref={rovingContainerRef}
          className="sidebar-overview-sections"
          onFocusCapture={onRovingFocusCapture}
          onKeyDown={(event) => {
            handleSidebarNavKeys(event)
            onArrowKeyDown(event)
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
                <section
                  key={group.key}
                  className="sidebar-overview-section sidebar-overview-section-profile sidebar-overview-section-empty-profile"
                  data-group-key={group.key}
                >
                  <div className="sidebar-overview-section-head">
                    <button
                      type="button"
                      className="sidebar-overview-section-toggle sidebar-overview-section-empty-agent"
                      title={t('shell.agents.newTopicUnder', { label: group.label })}
                      aria-label={t('shell.agents.newTopicUnder', { label: group.label })}
                      onClick={() => openStandby(profileId)}
                    >
                      <span className="sidebar-overview-section-title">{group.label}</span>
                      <span className="sidebar-section-plus-slot" aria-hidden="true">
                        <HelmxIcon name="plus" size={13} className="sidebar-overview-section-plus" />
                      </span>
                    </button>
                  </div>
                </section>
              )
            }

            const collapsed = activeCollapsedKeys.has(group.key)
            const headingId = `${sectionIdPrefix}-${group.key}`
            const showCount = group.kind !== 'profile' || collapsed
            return (
              <section
                key={group.key}
                className={`sidebar-overview-section sidebar-overview-section-${group.kind}${group.bucket ? ` sidebar-overview-section-${group.bucket}` : ''}`}
                data-group-key={group.key}
                aria-labelledby={headingId}
              >
                <div className="sidebar-overview-section-head">
                  <button
                    id={headingId}
                    type="button"
                    className="sidebar-overview-section-toggle"
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroupCollapsed(group.key)}
                  >
                    <span
                      className={`sidebar-overview-section-title${group.kind === 'node' && group.nodeId !== 'local' ? ' mono' : ''}`}
                    >
                      {group.label}
                    </span>
                    <HelmxIcon
                      name={collapsed ? 'chevron-right' : 'chevron-down'}
                      size={12}
                      className="sidebar-overview-section-chevron"
                    />
                    {showCount && (
                      <span className="sidebar-overview-section-count tabular-nums">{group.cards.length}</span>
                    )}
                  </button>
                  {group.kind === 'profile' && group.canCreateConversation === true && group.profileId !== undefined && (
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
                </div>
                {!collapsed && (
                  <div className="sidebar-overview-list">
                    {group.cards.map((card) => (
                      <SidebarWorkingSetTreeItem
                        key={card.root.id}
                        card={card}
                        descendantSlice={descendantSlicesByRoot.get(card.root.id) ?? EMPTY_DESCENDANT_SLICE}
                        expanded={expandedCardIds.has(card.root.id)}
                        store={store}
                        viewedConversationIds={viewedConversationIds}
                        hideProfileMeta={groupBy === 'profile'}
                        hideNodeMeta={groupBy === 'node'}
                        batchMode={batch.batchMode}
                        selected={batch.selectedIds.has(card.root.id)}
                        onOpenConversation={openConversation}
                        onOpenSplit={openSplit}
                        onToggleExpanded={toggleCardExpanded}
                        onToggleSelect={batch.toggleSelect}
                      />
                    ))}
                  </div>
                )}
              </section>
            )
          })}
        </div>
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
