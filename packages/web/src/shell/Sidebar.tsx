import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Badge, Button,
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  OverlayLayerContext,
  StatusLight,
  Tooltip,
  createNavigableItemHandlers,
  useArrowItemNavigation,
  useIsomorphicLayoutEffect,
  usePersistedState,
  useWindowHeader,
  type OverlayLayer,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isModEnter } from '../lib/keyboard-modifiers.js'
import { isConversationGroupScreen, matchesScreenEntryTarget } from '../lib/space-navigation.js'
import {
  useAuthConnection,
  useConversations,
  useFocusMode,
  useGroupedUi,
  useHelmxExternalStore,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useSidebarCollapsed,
  useStoreActions,
  useUiPreferences,
} from '../lib/store-context.js'
import { CENTER_META, CENTER_TARGETS, isSameResolvedTarget, resolveTargetString, spaceForTarget, type ResolvedTarget, type SidebarSpace } from '../lib/types.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { composeAttentionSummary, type GlobalAttentionIndicator } from './attention-model.js'
import { buildCanonicalScreenSidebarEntries, partitionSidebarViewEntries, type CanonicalSidebarScreenEntry } from './rail-views-preference.js'
import { useScreenSidebarSlot } from './screen-sidebar-slot-context.js'
import { formatModShortcut } from './shortcuts-model.js'
import { SIDEBAR_NAV_GROUP_ROVING_SELECTOR, handleSidebarNavKeys } from './sidebar-keyboard.js'
import {
  composeSidebarBadgeLabel,
  extractSidebarViews,
  isPinnedOpenClickEvent,
  isSplitOpenClickEvent,
  presenceNavClassSuffix,
  resolveSidebarBadgeStatusTone,
  resolveSidebarTabTarget,
  resolveSidebarTargetPresence,
  shouldSkipNavRowClick,
  sidebarBadgeCountLabel,
  type SidebarStoreView,
  type SidebarViewItem,
} from './sidebar-model.js'
import { SidebarConversationBrowser, SidebarScopeTabs } from './SidebarConversationGroups.js'
import { useSidebarNavigation } from './use-sidebar-navigation.js'
import { SidebarPaneTag, StatusDot } from './SidebarPrimitives.js'
import { RailToolsMenu } from './RailToolsMenu.js'
import { SidebarResizeHandle } from './SidebarResizeHandle.js'
import { SidebarViewsManager } from './SidebarViewsManager.js'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  SIDEBAR_WIDTH_STATE_KEY,
  clampSidebarWidth,
  computeSidebarMaxWidth,
  parsePersistedSidebarWidth,
  resolveSidebarResizeActive,
} from './sidebar-width-model.js'
import { useGlobalAttention, useViewsSpaceAttention } from './use-attention-indicator.js'
import { useSidebarBadges } from './use-sidebar-badges.js'
import { isMultiDocBaseTabKey, targetToWorkspaceTabKey } from './workspace-tabs-model.js'

const SPACE_META = {
  conversations: { icon: 'message-square', labelKey: 'shell.space.conversations', headerKey: 'shell.sidebar.spaceHeaderConversations' },
  views: { icon: 'layout-grid', labelKey: 'shell.space.views', headerKey: 'common.views' },
  settings: { icon: 'settings', labelKey: 'shell.space.settings', headerKey: 'common.settings' },
} as const

const makeSidebarTargetRowHandlers = (open: (pinned: boolean) => void, onOpenSplit?: () => void) =>
  createNavigableItemHandlers({ onOpen: ({ pinned }) => open(pinned), ...(onOpenSplit ? { onOpenSplit } : {}), shouldIgnoreRowEvent: shouldSkipNavRowClick })

function SidebarPluginSlotMount({ hidden, onNavigateClose }: { hidden: boolean; onNavigateClose?: () => void }): ReactNode {
  const ctx = useScreenSidebarSlot()
  const overlayLayer = useContext(OverlayLayerContext)
  const localRef = useRef<HTMLDivElement | null>(null)
  const overlayLayerRef = useRef<OverlayLayer | null>(overlayLayer)
  overlayLayerRef.current = overlayLayer
  const attach = ctx?.attachSlotElement
  const setSlotOverlayLayer = ctx?.setSlotOverlayLayer
  const detach = ctx?.detachSlotElement
  const effectiveClose = onNavigateClose ?? ctx?.closeMobileSidebar

  useIsomorphicLayoutEffect(() => {
    const el = localRef.current
    if (!el || !attach || !detach) return
    attach(el, overlayLayerRef.current)
    return () => detach(el)
  }, [attach, detach])

  useIsomorphicLayoutEffect(() => {
    const el = localRef.current
    if (!el || !setSlotOverlayLayer) return
    setSlotOverlayLayer(el, overlayLayer)
  }, [setSlotOverlayLayer, overlayLayer])

  useEffect(() => {
    const el = localRef.current
    const host = el?.parentElement ?? null
    if (!el || !host || !effectiveClose) return
    const pending = new WeakSet<Event>()
    const onCapture = (e: MouseEvent) => {
      const marker = e.target instanceof Element ? e.target.closest('[data-sidebar-nav-close]') : null
      if (marker && el.contains(marker) && marker.getAttribute('data-sidebar-nav-close') === 'true') pending.add(e)
    }
    const onBubble = (e: MouseEvent) => { if (pending.delete(e)) effectiveClose() }
    el.addEventListener('click', onCapture, true)
    host.addEventListener('click', onBubble)
    return () => { el.removeEventListener('click', onCapture, true); host.removeEventListener('click', onBubble) }
  }, [effectiveClose])

  return <div ref={localRef} className="sidebar-plugin-slot" hidden={hidden} />
}

function SidebarOpenMenu({ label, onOpen }: { label: string; onOpen: () => void }) {
  const { t } = useWebLocale()
  return (
    <span className="sidebar-split-action">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton variant="ghost" size="xs" tabIndex={-1} icon="more" className="sidebar-more-btn" label={t('shell.tasks.more')} />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent align="end">
            <DropdownMenuItem icon="panel-right" onSelect={onOpen}>{label}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
    </span>
  )
}

function ViewNavGroup({
  store, pinnedEntries = [], openSidebarTarget, onSelectView,
}: {
  store: SidebarStoreView
  pinnedEntries?: ReadonlyArray<SidebarViewItem>
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onSelectView?: () => void
}) {
  const { locale, t } = useWebLocale()
  const navKeys = useArrowItemNavigation({ itemSelector: SIDEBAR_NAV_GROUP_ROVING_SELECTOR, orientation: 'vertical', roving: true })
  const viewItems = useMemo(
    () => extractSidebarViews(store.groupedUi.sidebarItems, store.conversations, locale, store.groupedUi.screens, store.uiPreferences?.sidebarViews),
    [store.groupedUi.sidebarItems, store.groupedUi.screens, store.conversations, locale, store.uiPreferences?.sidebarViews],
  )
  const allViewItems = useMemo(() => (pinnedEntries.length > 0 ? [...viewItems, ...pinnedEntries] : viewItems), [viewItems, pinnedEntries])
  const viewBadges = useSidebarBadges(allViewItems)
  const clientItems = store.groupedUi.sidebarItems.filter((item) => item.spec.client !== undefined && resolveTargetString(item.spec.target ?? '', store.conversations) === null)
  if (viewItems.length === 0 && pinnedEntries.length === 0 && clientItems.length === 0) return null

  const renderViewRow = (view: SidebarViewItem): ReactNode => {
    const presence = resolveSidebarTargetPresence(store, (target) => matchesScreenEntryTarget(target, view.target))
    const badge = viewBadges.get(view.key) ?? null
    const viewLabel = composeSidebarBadgeLabel(view.label, badge)
    const openSplit = () => { onSelectView?.(); store.openTarget(view.target, { split: true }) }
    const { rowHandlers, buttonHandlers } = makeSidebarTargetRowHandlers(
      (pinned) => { onSelectView?.(); openSidebarTarget(view.target, pinned ? { tabMode: 'pinned' } : undefined) },
      openSplit,
    )
    return (
      <div key={view.key} className={`nav-item${presenceNavClassSuffix(presence)}`} {...rowHandlers}>
        <button type="button" className="nav-item-main nav-open" title={viewLabel} aria-label={viewLabel} aria-current={presence.active ? 'page' : undefined} {...buttonHandlers}>
          <HelmxIcon name={view.icon} size={14} />
          <span className="nav-item-label">{view.label}</span>
        </button>
        <span className="nav-item-meta">
          <SidebarPaneTag paneTag={presence.paneTag} />
          {badge && !badge.dot && badge.count > 0 && <Badge tone={badge.tone === 'error' ? 'err' : badge.tone} className="tabular-nums sidebar-view-badge">{sidebarBadgeCountLabel(badge.count)}</Badge>}
          {badge?.dot && <StatusLight tone={resolveSidebarBadgeStatusTone(badge)} size="sm" decorative className="sidebar-view-badge-dot" />}
          <SidebarOpenMenu label={t(store.primaryTarget.kind === 'group' ? 'shell.sidebar.openInGroup' : 'shell.sidebar.openInRightSplit')} onOpen={openSplit} />
        </span>
      </div>
    )
  }

  return (
    <div ref={navKeys.containerRef} className="sidebar-group" onFocusCapture={navKeys.onFocusCapture} onKeyDown={(e) => { handleSidebarNavKeys(e); navKeys.onKeyDown(e) }}>
      {clientItems.map((item) => (
        <div key={`client:${item.pluginId}/${item.spec.id}`} className="sidebar-client-item">
          <PluginUiView pluginId={item.pluginId} spec={item.spec} label={t('shell.sidebar.itemLabel', { id: item.spec.id })} />
        </div>
      ))}
      <div className="sidebar-views-unpinned">{viewItems.map(renderViewRow)}</div>
      {pinnedEntries.length > 0 && (
        <div className="sidebar-pinned-views-section" data-testid="sidebar-pinned-views-section">
          <div className="sidebar-group-header sidebar-pinned-views-header">{t('shell.sidebar.pinnedViewsHeader')}</div>
          {pinnedEntries.map(renderViewRow)}
        </div>
      )}
    </div>
  )
}

function ActivityRail({
  sseConnected, onToggleSidebarCollapsed, sidebarCollapsed, drawerMode = false, hasActivePluginSidebar = false,
  onExpandSidebar, onOpenCommandPalette, onOpenShortcuts, onOpenChangelog, attentionIndicator, space, suppressQuickEntryActive = false,
  onOpenSpace, quickEntries, store, openSidebarTarget, onNavigate, onQuickEntrySelect,
  compact = false, hasViews = true, suppressQuickEntryDots = false,
}: {
  sseConnected: boolean
  onToggleSidebarCollapsed?: () => void
  sidebarCollapsed: boolean
  drawerMode?: boolean
  hasActivePluginSidebar?: boolean
  onExpandSidebar?: () => void
  onOpenCommandPalette: () => void
  onOpenShortcuts: () => void
  onOpenChangelog: () => void
  attentionIndicator: GlobalAttentionIndicator
  space: SidebarSpace | null
  suppressQuickEntryActive?: boolean
  onOpenSpace: (space: SidebarSpace) => void
  quickEntries: SidebarViewItem[]
  store: SidebarStoreView
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onNavigate?: () => void
  onQuickEntrySelect?: () => void
  /** 移动端抽屉且底部导航可见：轨道只保留底栏没有的入口（视图目录与固定视图），其余由底栏承担。 */
  compact?: boolean
  /** 是否存在任何可打开的视图；为 false 时精简轨道不再渲染视图空间按钮。 */
  hasViews?: boolean
  /** 固定视图已在侧栏「快捷栏视图」分区带徽标列出时，轨道不再重复画同一状态点。 */
  suppressQuickEntryDots?: boolean
}) {
  const { t } = useWebLocale()
  const railNav = useArrowItemNavigation<HTMLElement>({ itemSelector: 'button.rail-btn, .activity-rail-footer button', orientation: 'vertical', roving: true })
  const quickEntryBadges = useSidebarBadges(quickEntries)
  const viewsAttention = useViewsSpaceAttention()
  const attentionSummary = composeAttentionSummary(attentionIndicator, t)
  const hasAttentionSignal = attentionIndicator.totalCount > 0 && attentionIndicator.tone !== null
  const commandPaletteLabel = drawerMode ? t('shell.globalSearch') : t('shell.sidebar.openCommandPalette', { shortcut: formatModShortcut('K') })
  const spaceKeys: SidebarSpace[] = compact ? (hasViews ? ['views'] : []) : ['conversations', 'views', 'settings']

  const railHeaderRef = useWindowHeader<HTMLElement>(true)
  const assignRail = useCallback((node: HTMLElement | null) => {
    railNav.containerRef.current = node
    railHeaderRef(node)
  }, [railNav.containerRef, railHeaderRef])

  return (
    <nav ref={assignRail} className="activity-rail" aria-label={t('shell.sidebar.mainNavigation')} onKeyDown={railNav.onKeyDown} onFocusCapture={railNav.onFocusCapture}>
      <div className="activity-rail-brand" title="Helmx">
        <img src="/favicon.svg" alt="" width="30" height="30" />
        <StatusDot connected={sseConnected} />
      </div>
      {!drawerMode && (
        <Tooltip content={t('shell.sidebar.expandNavWithShortcut', { shortcut: formatModShortcut('B') })} side="right">
          <button type="button" className="rail-btn desktop-sidebar-expand-btn" aria-label={t('shell.sidebar.expandNav')} onClick={() => onToggleSidebarCollapsed?.()}>
            <HelmxIcon name="chevron-right" size={16} />
          </button>
        </Tooltip>
      )}
      {!compact && (
        <Tooltip content={commandPaletteLabel} side="right">
          <button type="button" className="rail-btn rail-search-btn" aria-label={commandPaletteLabel} onClick={onOpenCommandPalette}>
            <HelmxIcon name="search" size={16} />
          </button>
        </Tooltip>
      )}
      {spaceKeys.length > 0 && (
        <div className="activity-rail-spaces">
          {spaceKeys.map((key) => {
            const baseLabel = t(SPACE_META[key].labelKey)
            const active = space === key
            const tone = key === 'conversations' ? (hasAttentionSignal ? attentionIndicator.tone : null) : key === 'views' ? viewsAttention.tone : null
            const summary = key === 'conversations' ? attentionSummary : key === 'views' ? viewsAttention.summary : ''
            const catalogHidden = !active || (key === 'views' && hasActivePluginSidebar)
            const collapsedOnly = tone !== null && !catalogHidden && sidebarCollapsed
            const showBadge = (tone !== null && catalogHidden) || collapsedOnly
            const label = showBadge && summary ? `${baseLabel} · ${summary}` : baseLabel
            return (
              <Tooltip content={label} side="right" key={key}>
                <button type="button" className={`rail-btn rail-space-btn${active ? ' rail-btn-active' : ''}`} aria-label={label} aria-current={active ? 'page' : undefined} onClick={() => onOpenSpace(key)}>
                  <HelmxIcon name={SPACE_META[key].icon} size={16} />
                  {showBadge && tone && <StatusLight tone={tone} size="sm" decorative className={`rail-space-dot${collapsedOnly ? ' rail-space-dot-collapsed-only' : ''}`} />}
                </button>
              </Tooltip>
            )
          })}
        </div>
      )}
      {quickEntries.length > 0 && (
        <div className="activity-rail-quick">
          {quickEntries.map((entry) => {
            const matchesCurrent = matchesScreenEntryTarget(store.primaryTarget, entry.target)
            const matchesSplit = store.rightOpen && store.rightTarget !== null && matchesScreenEntryTarget(store.rightTarget, entry.target)
            const entryActive = !suppressQuickEntryActive && matchesCurrent
            const isMultiDoc = isMultiDocBaseTabKey(targetToWorkspaceTabKey(entry.target, store.groupedUi.screens), store.groupedUi.screens)
            const keepDrawerOpen = drawerMode && isMultiDoc
            const badge = quickEntryBadges.get(entry.key) ?? null
            const entryLabel = composeSidebarBadgeLabel(entry.label, badge)
            const openPinned = () => {
              onQuickEntrySelect?.()
              openSidebarTarget(matchesCurrent ? store.primaryTarget : entry.target, { tabMode: 'pinned' })
              if (!keepDrawerOpen) onNavigate?.()
            }
            const openSplit = () => { store.openTarget(entry.target, { split: true }); onNavigate?.() }
            return (
              <Tooltip content={store.primaryTarget.kind === 'group' ? `${entryLabel} · ${t('shell.sidebar.openInGroup')} (Shift)` : t('shell.sidebar.quickEntrySplitHint', { label: entryLabel })} side="right" key={entry.key}>
                <button
                  type="button"
                  className={`rail-btn rail-quick-btn${entryActive ? ' rail-btn-active' : ''}${!entryActive && matchesSplit ? ' rail-btn-split' : ''}`}
                  aria-label={entryLabel}
                  aria-current={entryActive ? 'page' : undefined}
                  onClick={(e) => {
                    if (isSplitOpenClickEvent(e)) { e.preventDefault(); openSplit(); return }
                    const pinned = isPinnedOpenClickEvent(e)
                    if (pinned) e.preventDefault()
                    if (matchesCurrent && suppressQuickEntryActive && !pinned) { onQuickEntrySelect?.(); return }
                    if (entryActive && !pinned) {
                      if (sidebarCollapsed && !drawerMode) { if (hasActivePluginSidebar) onExpandSidebar?.(); return }
                      if (isMultiDoc && !isSameResolvedTarget(store.primaryTarget, entry.target)) {
                        onQuickEntrySelect?.(); store.openTarget(entry.target, { history: 'push' }); onNavigate?.()
                      }
                      return
                    }
                    onQuickEntrySelect?.()
                    openSidebarTarget(pinned && entryActive ? store.primaryTarget : entry.target, pinned ? { tabMode: 'pinned' } : undefined)
                    if (!keepDrawerOpen) onNavigate?.()
                  }}
                  onKeyDown={(e) => { if (isModEnter(e)) { e.preventDefault(); e.stopPropagation(); openSplit() } }}
                  onDoubleClick={openPinned}
                  onMouseDown={(e) => { if (e.button === 1) e.preventDefault() }}
                  onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); openPinned() } }}
                >
                  <HelmxIcon name={entry.icon} size={16} />
                  {badge && !suppressQuickEntryDots && <StatusLight tone={resolveSidebarBadgeStatusTone(badge)} size="sm" decorative className="rail-quick-dot" />}
                </button>
              </Tooltip>
            )
          })}
        </div>
      )}
      {!compact && (
        <div className="activity-rail-footer">
          <RailToolsMenu
            side={drawerMode ? 'top' : 'right'}
            align={drawerMode ? 'start' : 'end'}
            showShortcutHints={!drawerMode}
            onOpenShortcuts={onOpenShortcuts}
            onOpenChangelog={onOpenChangelog}
          />
        </div>
      )}
    </nav>
  )
}

function SettingsNavGroup({
  store, openSidebarTarget, onNavigate,
}: {
  store: SidebarStoreView
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onNavigate?: () => void
}) {
  const { t } = useWebLocale()
  const navKeys = useArrowItemNavigation({ itemSelector: SIDEBAR_NAV_GROUP_ROVING_SELECTOR, orientation: 'vertical', roving: true })
  return (
    <div ref={navKeys.containerRef} className="sidebar-group settings-nav" onFocusCapture={navKeys.onFocusCapture} onKeyDown={navKeys.onKeyDown}>
      {CENTER_TARGETS.map((key) => {
        const presence = resolveSidebarTargetPresence(store, (target) => target.kind === key)
        const openSplit = store.primaryTarget.kind === 'group' ? undefined : () => { store.openTarget({ kind: key }, { split: true }); onNavigate?.() }
        const { rowHandlers, buttonHandlers } = makeSidebarTargetRowHandlers(
          (pinned) => { openSidebarTarget({ kind: key }, pinned ? { tabMode: 'pinned' } : undefined); onNavigate?.() },
          openSplit,
        )
        return (
          <div key={key} className={`nav-item settings-nav-item${presenceNavClassSuffix(presence)}`} {...rowHandlers}>
            <button type="button" className="nav-item-main nav-open" aria-current={presence.active ? 'page' : undefined} {...buttonHandlers}>
              <HelmxIcon name={CENTER_META[key].icon} size={14} />
              <span className="nav-item-label">{t(CENTER_META[key].labelKey)}</span>
            </button>
            <span className="nav-item-meta">
              <SidebarPaneTag paneTag={presence.paneTag} />
              {openSplit && <SidebarOpenMenu label={t('shell.sidebar.openInRightSplit')} onOpen={openSplit} />}
            </span>
          </div>
        )
      })}
    </div>
  )
}

export interface SidebarProps {
  onClose?: () => void
  onNavigateClose?: () => void
  id?: string
  drawerMode?: boolean
  drawerOpen?: boolean
  sidebarRef?: RefObject<HTMLElement | null>
  portalContainer?: HTMLElement | null
  onDrawerContent?: (node: HTMLElement | null) => void
  onCloseAutoFocus?: (event: Event) => void
  onContainerTabKeyDown?: (event: React.KeyboardEvent<HTMLElement>) => void
  onResizingChange?: (resizing: boolean) => void
  /** 移动端底部导航当前是否可见；可见时抽屉轨道不再重复底栏已有的会话 / 设置 / 搜索 / 工具入口。 */
  mobileBottomNavVisible?: boolean
  /** 从侧栏打开全局浮层：宿主决定是否先关闭移动端抽屉再挂载浮层（抽屉内触发器会随抽屉卸载）。 */
  onOpenOverlay?: (open: () => void) => void
}

export function Sidebar({
  onClose, onNavigateClose, id, drawerMode = false, drawerOpen = false, sidebarRef,
  portalContainer, onDrawerContent, onCloseAutoFocus, onContainerTabKeyDown, onResizingChange, mobileBottomNavVisible = false, onOpenOverlay,
}: SidebarProps = {}) {
  const externalStore = useHelmxExternalStore()
  const { sseConnected } = useAuthConnection()
  const uiPreferences = useUiPreferences()
  const sidebarViewsPref = uiPreferences.sidebarViews
  const { primaryTarget, rightTarget, rightOpen, focusedPanel } = useLocationTargets()
  const focusMode = useFocusMode()
  const sidebarCollapsed = useSidebarCollapsed()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const conversations = useConversations()
  const { profiles } = useProfilesSlice()
  const { openTarget, pushNotice, openSpace, updateSidebarViewsPreference, resetSidebarViewsPreference, setActiveModal, setSidebarCollapsed, toggleSidebarCollapsed } = useStoreActions()
  const { locale, t } = useWebLocale()

  const openSidebarTarget = useCallback(
    (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => openTarget(resolveSidebarTabTarget(target, externalStore?.getWorkspaceTabs(), groupedUi.screens), opts),
    [externalStore, groupedUi.screens, openTarget],
  )
  const sidebarStore = useMemo<SidebarStoreView>(
    () => ({ primaryTarget, rightTarget, rightOpen, focusedPanel, conversations, profiles, plugins, groupedUi, locale, openTarget, pushNotice, uiPreferences }),
    [primaryTarget, rightTarget, rightOpen, focusedPanel, conversations, profiles, plugins, groupedUi, locale, openTarget, pushNotice, uiPreferences],
  )
  const canonicalScreenEntries = useMemo<CanonicalSidebarScreenEntry[]>(
    () => buildCanonicalScreenSidebarEntries({ sidebarItems: groupedUi.sidebarItems, screens: groupedUi.screens, conversations, locale, plugins }),
    [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, plugins],
  )
  const partitionedViews = useMemo(() => partitionSidebarViewEntries(canonicalScreenEntries, sidebarViewsPref), [canonicalScreenEntries, sidebarViewsPref])
  const railQuickEntries = useMemo<SidebarViewItem[]>(
    () => partitionedViews.pinned.map(({ key, pluginId, label, icon, order, target, badge }) => ({ key, pluginId, label, icon, order, target, ...(badge !== undefined ? { badge } : {}) })),
    [partitionedViews.pinned],
  )
  const activeQuickEntry = useMemo(() => railQuickEntries.find((e) => matchesScreenEntryTarget(primaryTarget, e.target)) ?? null, [railQuickEntries, primaryTarget])
  const navigation = useSidebarNavigation(primaryTarget)
  const groupScreen = isConversationGroupScreen(primaryTarget, groupedUi.sidebarItems)
  const isQuickEntrySpace = !groupScreen && activeQuickEntry !== null
  const baseSpace: SidebarSpace | null = groupScreen ? 'conversations' : isQuickEntrySpace ? null : spaceForTarget(primaryTarget)
  const { indicator: attentionIndicator, background, viewedConversationIds } = useGlobalAttention()
  const sidebarSlotCtx = useScreenSidebarSlot()
  const sidebarClaim = sidebarSlotCtx?.claim ?? null

  const [showViewsCatalog, setShowViewsCatalog] = useState(false)
  const [viewsPanelOverride, setViewsPanelOverride] = useState(false)
  const [managingViews, setManagingViews] = useState(false)

  useEffect(() => { setShowViewsCatalog(false); setViewsPanelOverride(false); setManagingViews(false) }, [primaryTarget])
  useEffect(() => { if (sidebarClaim === null) setShowViewsCatalog(false) }, [sidebarClaim])
  useEffect(() => { if (drawerMode && !drawerOpen) { setViewsPanelOverride(false); setManagingViews(false) } }, [drawerMode, drawerOpen])

  const effectiveViewsOverride = viewsPanelOverride || managingViews
  const space: SidebarSpace | null = effectiveViewsOverride ? 'views' : baseSpace
  const pluginSidebarActive = !effectiveViewsOverride && sidebarClaim !== null && (isQuickEntrySpace || (baseSpace === 'views' && !showViewsCatalog))
  const showBackToViewsBtn = !effectiveViewsOverride && baseSpace === 'views' && pluginSidebarActive
  const isSidebarlessQuickEntry = !effectiveViewsOverride && isQuickEntrySpace && sidebarClaim === null
  const hideDesktopContext = !drawerMode && isSidebarlessQuickEntry
  const mobileViewsFallback = drawerMode && isSidebarlessQuickEntry
  const contextSpace: SidebarSpace | null = mobileViewsFallback ? 'views' : space

  const [viewportWidth, setViewportWidth] = useState<number | null>(() => (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : null))
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => setViewportWidth(Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : null)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const [persistedSidebarWidth, setPersistedSidebarWidth] = usePersistedState<number>(SIDEBAR_WIDTH_STATE_KEY, DEFAULT_SIDEBAR_WIDTH, { tier: 'local', parse: parsePersistedSidebarWidth })
  const [dragSidebarWidth, setDragSidebarWidth] = useState<number | null>(null)
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const canResizeSidebar = resolveSidebarResizeActive({ drawerMode, sidebarCollapsed, railOnly: hideDesktopContext })
  const effectiveSidebarWidth = clampSidebarWidth(dragSidebarWidth ?? persistedSidebarWidth, viewportWidth)

  const handleCommitSidebarWidth = useCallback((next: number) => { setDragSidebarWidth(null); setPersistedSidebarWidth(clampSidebarWidth(next)) }, [setPersistedSidebarWidth])
  const handleCancelSidebarDrag = useCallback(() => setDragSidebarWidth(null), [])
  useEffect(() => { if (!canResizeSidebar) { setDragSidebarWidth(null); setResizingSidebar(false) } }, [canResizeSidebar])
  useEffect(() => { onResizingChange?.(canResizeSidebar && resizingSidebar); return () => onResizingChange?.(false) }, [canResizeSidebar, resizingSidebar, onResizingChange])

  const useQuickHeader = !groupScreen && !effectiveViewsOverride && !mobileViewsFallback && activeQuickEntry !== null
  const spaceHeaderLabel = useQuickHeader ? activeQuickEntry.label : t(SPACE_META[contextSpace ?? 'settings'].headerKey)
  const headerIconName = useQuickHeader ? activeQuickEntry.icon : SPACE_META[contextSpace ?? 'settings'].icon

  const internalSidebarRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (focusMode || (drawerMode && !drawerOpen)) return
    const root = internalSidebarRef.current
    if (!root) return
    root.querySelector('.activity-rail [aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' })
    if (contextSpace !== 'conversations') root.querySelector('.sidebar-scroll [aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [drawerMode, drawerOpen, focusMode, primaryTarget, contextSpace])

  const assignSidebarRef = useCallback((node: HTMLElement | null) => {
    internalSidebarRef.current = node
    if (sidebarRef) (sidebarRef as MutableRefObject<HTMLElement | null>).current = node
  }, [sidebarRef])

  const assignMobileDrawerRef = useCallback((node: HTMLElement | null) => {
    assignSidebarRef(node)
    onDrawerContent?.(node)
  }, [assignSidebarRef, onDrawerContent])

  const handleNavigate = onNavigateClose ?? onClose
  const openOverlay = onOpenOverlay ?? ((open: () => void) => open())
  const registerClose = sidebarSlotCtx?.registerCloseMobileSidebar
  useEffect(() => {
    if (!registerClose || !handleNavigate) return
    registerClose(handleNavigate)
    return () => registerClose(null)
  }, [registerClose, handleNavigate])

  const isModalDrawerOpen = drawerMode && drawerOpen
  const resetViewOverrides = () => { setShowViewsCatalog(false); setViewsPanelOverride(false); setManagingViews(false) }

  const clientSidebarItems = groupedUi.sidebarItems.filter((item) => item.spec.client !== undefined && resolveTargetString(item.spec.target ?? '', conversations) === null)
  const hasSidebarViews = canonicalScreenEntries.length > 0 || clientSidebarItems.length > 0
  const compactRail = drawerMode && mobileBottomNavVisible
  const showRail = !compactRail || hasSidebarViews || railQuickEntries.length > 0
  // 固定视图已在可见的「快捷栏视图」分区带徽标列出时，轨道图标不再重复画同一状态点；折叠态仍靠轨道点提示。
  const pinnedCatalogVisible = contextSpace === 'views' && !pluginSidebarActive && !managingViews && !(sidebarCollapsed && !drawerMode)

  const headerRef = useWindowHeader()
  const sidebarContent = (
    <>
      {showRail && (
        <ActivityRail
          compact={compactRail}
          hasViews={hasSidebarViews}
          suppressQuickEntryDots={pinnedCatalogVisible}
          sseConnected={sseConnected}
          onToggleSidebarCollapsed={toggleSidebarCollapsed}
          sidebarCollapsed={sidebarCollapsed}
          drawerMode={drawerMode}
          hasActivePluginSidebar={pluginSidebarActive}
          onExpandSidebar={() => setSidebarCollapsed(false)}
          onOpenCommandPalette={() => openOverlay(() => setActiveModal({ kind: 'command-palette' }))}
          onOpenShortcuts={() => openOverlay(() => setActiveModal({ kind: 'shortcuts' }))}
          onOpenChangelog={() => openOverlay(() => setActiveModal({ kind: 'hub-changelog' }))}
          attentionIndicator={attentionIndicator}
          space={space}
          suppressQuickEntryActive={effectiveViewsOverride}
          onOpenSpace={(nextSpace) => {
            if (nextSpace === 'views') {
              const hasUnpinned = partitionedViews.unpinned.length > 0
              const hasViewDestination = partitionedViews.unpinned.some(item => !isConversationGroupScreen(item.target, groupedUi.sidebarItems))
              if (effectiveViewsOverride) {
                if (sidebarCollapsed && !drawerMode) { setSidebarCollapsed(false); return }
                setManagingViews(false); setViewsPanelOverride(false)
                if (hasViewDestination && baseSpace !== 'views' && !drawerMode) openSpace('views')
                return
              }
              if (!hasUnpinned && canonicalScreenEntries.length > 0) {
                if (sidebarCollapsed && !drawerMode) setSidebarCollapsed(false)
                setViewsPanelOverride(true); setManagingViews(true)
                return
              }
              if (mobileViewsFallback || groupScreen || (hasUnpinned && !hasViewDestination)) {
                if (sidebarCollapsed && !drawerMode) setSidebarCollapsed(false)
                setViewsPanelOverride(true)
                return
              }
              if (baseSpace === 'views') {
                if (sidebarClaim !== null) {
                  if (sidebarCollapsed && !drawerMode) { setSidebarCollapsed(false); setShowViewsCatalog(true) }
                  else setShowViewsCatalog((p) => !p)
                } else if (sidebarCollapsed && !drawerMode) setSidebarCollapsed(false)
                return
              }
              openSpace('views')
              return
            }
            setManagingViews(false); setViewsPanelOverride(false)
            if (nextSpace === baseSpace) { if (sidebarCollapsed && !drawerMode) setSidebarCollapsed(false); return }
            openSpace(nextSpace)
          }}
          quickEntries={railQuickEntries}
          store={sidebarStore}
          openSidebarTarget={openSidebarTarget}
          onNavigate={handleNavigate}
          onQuickEntrySelect={resetViewOverrides}
        />
      )}
      <div className="sidebar-context">
        <div ref={headerRef} className="sidebar-header">
          {contextSpace === 'conversations' && navigation.directories.length > 0 ? (
            <SidebarScopeTabs navigation={navigation} background={background} viewedConversationIds={viewedConversationIds} />
          ) : <div className="sidebar-context-title">
            {showBackToViewsBtn ? (
              <Tooltip content={t('shell.sidebar.allViews')} side="bottom">
                <IconButton variant="ghost" size="sm" className="sidebar-back-to-views-btn" icon="arrow-left" aria-label={t('shell.sidebar.allViews')} onClick={() => setShowViewsCatalog(true)} />
              </Tooltip>
            ) : <HelmxIcon name={headerIconName} size={14} />}
            <span>{pluginSidebarActive ? (sidebarClaim.title ?? spaceHeaderLabel) : spaceHeaderLabel}</span>
          </div>}
          <div className="sidebar-header-actions">
            {contextSpace === 'views' && !pluginSidebarActive && !managingViews && canonicalScreenEntries.length > 0 && (
              <Tooltip content={t('shell.sidebar.viewsManageOpen')} side="bottom">
                <IconButton variant="ghost" size="sm" className="sidebar-views-manage-btn" icon="pin" aria-label={t('shell.sidebar.viewsManageOpen')} onClick={() => setManagingViews(true)} />
              </Tooltip>
            )}
            <Tooltip content={t('shell.sidebar.collapseNavWithShortcut', { shortcut: formatModShortcut('B') })} side="bottom">
              <IconButton variant="ghost" size="sm" className="desktop-sidebar-collapse-btn" icon="chevron-left" aria-label={t('shell.sidebar.collapseNav')} onClick={() => toggleSidebarCollapsed?.()} />
            </Tooltip>
            {onClose && <IconButton variant="ghost" size="sm" className="mobile-sidebar-close" icon={<HelmxIcon name="x" size={14} />} label={t('shell.nav.closeNav')} onClick={onClose} />}
          </div>
        </div>
        {contextSpace === 'conversations' && <div className="assistant-nav">
          <Button size="sm" variant="ghost" icon="orbit" aria-current={primaryTarget.kind === 'assistant' ? 'page' : undefined}
            onClick={() => { openSidebarTarget({ kind: 'assistant' }); handleNavigate?.() }}>{t('shell.assistant.title')}</Button>
          <IconButton size="sm" icon="activity" label={t('shell.assistant.activity')}
            onClick={() => openOverlay(() => setActiveModal({ kind: 'command-palette', initialScope: 'activity' }))} />
          {compactRail && <IconButton size="sm" icon="search" label={t('shell.globalSearch')}
            onClick={() => openOverlay(() => setActiveModal({ kind: 'command-palette' }))} />}
        </div>}
        <div className="sidebar-scroll">
          {contextSpace === 'conversations' ? (
            <SidebarConversationBrowser navigation={navigation} store={sidebarStore} background={background} viewedConversationIds={viewedConversationIds} onNavigate={handleNavigate} />
          ) : contextSpace === 'views' ? (
            pluginSidebarActive ? null : managingViews ? (
              <SidebarViewsManager
                entries={canonicalScreenEntries}
                preference={sidebarViewsPref}
                onChangePreference={updateSidebarViewsPreference}
                onResetPreference={resetSidebarViewsPreference}
                onDone={() => { setManagingViews(false); setViewsPanelOverride(false) }}
              />
            ) : (
              <ViewNavGroup store={sidebarStore} pinnedEntries={railQuickEntries} openSidebarTarget={openSidebarTarget} onSelectView={() => { resetViewOverrides(); handleNavigate?.() }} />
            )
          ) : contextSpace === 'settings' ? (
            <SettingsNavGroup store={sidebarStore} openSidebarTarget={openSidebarTarget} onNavigate={handleNavigate} />
          ) : null}
          <SidebarPluginSlotMount hidden={!pluginSidebarActive} onNavigateClose={handleNavigate} />
        </div>
      </div>
    </>
  )

  if (!drawerMode) {
    return (
      <>
        <aside
          id={id}
          ref={assignSidebarRef}
          className={`helmx-sidebar${hideDesktopContext ? ' helmx-sidebar-rail-only' : ''}${canResizeSidebar ? ' has-resizer' : ''}`}
          style={canResizeSidebar ? ({ '--helmx-sidebar-width': `${effectiveSidebarWidth}px` } as CSSProperties) : undefined}
          data-resizing={canResizeSidebar && resizingSidebar ? 'true' : undefined}
          data-helmx-region="sidebar"
          aria-hidden={focusMode || undefined}
          inert={focusMode || undefined}
        >
          {sidebarContent}
        </aside>
        {canResizeSidebar && (
          <SidebarResizeHandle
            width={effectiveSidebarWidth}
            minWidth={MIN_SIDEBAR_WIDTH}
            maxWidth={computeSidebarMaxWidth(viewportWidth)}
            onChange={setDragSidebarWidth}
            onCommit={handleCommitSidebarWidth}
            onCancel={handleCancelSidebarDrag}
            onDraggingChange={setResizingSidebar}
          />
        )}
      </>
    )
  }

  return (
    <>
      <Dialog open={isModalDrawerOpen} onOpenChange={(next) => { if (!next) onClose?.() }}>
        <DialogPortal container={portalContainer ?? undefined}>
          <DialogOverlay className="sidebar-backdrop" />
          <DialogContent
            asChild
            className="helmx-sidebar"
            aria-modal={true}
            aria-label={t('shell.sidebar.mainNavigation')}
            aria-describedby={undefined}
            onOpenAutoFocus={(e) => { e.preventDefault(); internalSidebarRef.current?.focus({ preventScroll: true }) }}
            onCloseAutoFocus={(e) => onCloseAutoFocus?.(e)}
            onEscapeKeyDown={(e) => {
              if (e.defaultPrevented) return
              const toastItem =
                (e.target instanceof Element ? e.target.closest<HTMLElement>('[data-helmx-toast-overlay] .toast-item') : null) ??
                (document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[data-helmx-toast-overlay] .toast-item') : null)
              if (toastItem) {
                e.preventDefault()
                const closeBtn = toastItem.querySelector<HTMLButtonElement>('.toast-close-btn:not(:disabled)')
                if (closeBtn) { closeBtn.click(); internalSidebarRef.current?.focus({ preventScroll: true }) }
                return
              }
              e.preventDefault()
              onClose?.()
            }}
            onKeyDown={(e) => onContainerTabKeyDown?.(e)}
          >
            <aside id={id} ref={assignMobileDrawerRef} className="helmx-sidebar" data-helmx-region="sidebar">
              <DialogTitle className="helmx-sr-only">{t('shell.sidebar.mainNavigation')}</DialogTitle>
              {sidebarContent}
            </aside>
          </DialogContent>
        </DialogPortal>
      </Dialog>
      {!isModalDrawerOpen && <aside id={id} className="helmx-sidebar" aria-hidden="true" inert>{sidebarContent}</aside>}
    </>
  )
}
