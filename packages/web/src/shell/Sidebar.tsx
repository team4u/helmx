/**
 * 主导航侧栏（Activity Rail + Context Sidebar）。
 * Activity Rail（48px）承载三空间切换、插件 quickEntry 及语言/主题/变更日志；
 * Context Sidebar 承载对应空间列表、`<Screen sidebar={...}>` 插件槽位与移动端抽屉。
 */
import {
  useCallback,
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
  Badge,
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  HelmxIcon,
  IconButton,
  StatusLight,
  Tooltip,
  createNavigableItemHandlers,
  useArrowItemNavigation,
  useIsomorphicLayoutEffect,
  usePersistedState,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { readBrowserNotificationPermission } from '../lib/browser-notification.js'
import { isModEnter } from '../lib/keyboard-modifiers.js'
import { matchesScreenEntryTarget } from '../lib/space-navigation.js'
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
  useThemePreferencesState,
  useUiPreferences,
} from '../lib/store-context.js'
import {
  CENTER_TARGETS,
  isSameResolvedTarget,
  resolveTargetString,
  spaceForTarget,
  type ResolvedTarget,
  type SidebarSpace,
} from '../lib/types.js'
import { AppearanceMenuButton } from '../ui/AppearanceMenuButton.js'
import { LocaleMenuButton } from '../ui/LocaleMenuButton.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { composeAttentionSummary, type GlobalAttentionIndicator } from './attention-model.js'
import { useScreenSidebarSlot } from './screen-sidebar-slot-context.js'
import { formatModShortcut } from './shortcuts-model.js'
import { SIDEBAR_NAV_GROUP_ROVING_SELECTOR, handleSidebarNavKeys } from './sidebar-keyboard.js'
import {
  buildCanonicalScreenSidebarEntries,
  partitionSidebarViewEntries,
  type CanonicalSidebarScreenEntry,
} from './rail-views-preference.js'
import { SidebarViewsManager } from './SidebarViewsManager.js'
import {
  SIDEBAR_BADGE_STATUS_TONE,
  composeSidebarBadgeLabel,
  extractSidebarViews,
  isPinnedOpenClickEvent,
  isSplitOpenClickEvent,
  presenceNavClassSuffix,
  resolveSidebarTabTarget,
  resolveSidebarTargetPresence,
  shouldSkipNavRowClick,
  sidebarBadgeCountLabel,
  type SidebarStoreView,
  type SidebarViewItem,
} from './sidebar-model.js'
import { SidebarConversationList } from './SidebarConversationList.js'
import { HoverIconButton, SidebarPaneTag, StatusDot } from './SidebarPrimitives.js'
import { SidebarResizeHandle } from './SidebarResizeHandle.js'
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

type CenterKey = (typeof CENTER_TARGETS)[number]

const CENTER_META: Record<
  CenterKey,
  {
    icon: string
    labelKey:
      | 'shell.center.profiles'
      | 'shell.center.models'
      | 'shell.center.skills'
      | 'shell.center.nodes'
      | 'shell.center.plugins'
  }
> = {
  profiles: { icon: 'bot', labelKey: 'shell.center.profiles' },
  models: { icon: 'key', labelKey: 'shell.center.models' },
  skills: { icon: 'sparkles', labelKey: 'shell.center.skills' },
  nodes: { icon: 'network', labelKey: 'shell.center.nodes' },
  plugins: { icon: 'puzzle', labelKey: 'shell.center.plugins' },
}

const SPACE_META: Record<
  SidebarSpace,
  {
    icon: string
    labelKey: 'shell.space.conversations' | 'shell.space.views' | 'shell.space.settings'
    headerKey:
      | 'shell.sidebar.spaceHeaderConversations'
      | 'shell.sidebar.viewsHeader'
      | 'shell.sidebar.spaceHeaderSettings'
  }
> = {
  conversations: {
    icon: 'message-square',
    labelKey: 'shell.space.conversations',
    headerKey: 'shell.sidebar.spaceHeaderConversations',
  },
  views: {
    icon: 'layout-grid',
    labelKey: 'shell.space.views',
    headerKey: 'shell.sidebar.viewsHeader',
  },
  settings: {
    icon: 'settings',
    labelKey: 'shell.space.settings',
    headerKey: 'shell.sidebar.spaceHeaderSettings',
  },
}

function makeSidebarTargetRowHandlers(open: (pinned: boolean) => void, onOpenSplit?: () => void) {
  return createNavigableItemHandlers({
    onOpen: ({ pinned }) => open(pinned),
    ...(onOpenSplit !== undefined ? { onOpenSplit } : {}),
    shouldIgnoreRowEvent: shouldSkipNavRowClick,
  })
}

/**
 * Persistent DOM portal target for `<Screen sidebar={...}>` inside `.sidebar-scroll`.
 * Uses capture-on-slot + bubble-on-parent so React portal `onClick` always runs before closing mobile drawer.
 */
function SidebarPluginSlotMount({
  hidden,
  onNavigateClose,
}: {
  hidden: boolean
  onNavigateClose?: () => void
}): ReactNode {
  const ctx = useScreenSidebarSlot()
  const localRef = useRef<HTMLDivElement | null>(null)
  const attach = ctx?.attachSlotElement
  const detach = ctx?.detachSlotElement
  const effectiveClose = onNavigateClose ?? ctx?.closeMobileSidebar

  useIsomorphicLayoutEffect(() => {
    const el = localRef.current
    if (el === null || attach === undefined || detach === undefined) return
    attach(el)
    return () => detach(el)
  }, [attach, detach])

  useEffect(() => {
    const el = localRef.current
    const bubbleHost = el?.parentElement ?? null
    if (el === null || bubbleHost === null || effectiveClose === undefined) return
    const pendingCloseEvents = new WeakSet<Event>()
    const handleCaptureClick = (event: MouseEvent): void => {
      const target = event.target instanceof Element ? event.target : null
      const marker = target?.closest('[data-sidebar-nav-close]') ?? null
      if (marker !== null && el.contains(marker) && marker.getAttribute('data-sidebar-nav-close') === 'true') {
        pendingCloseEvents.add(event)
      }
    }
    const handleBubbleClick = (event: MouseEvent): void => {
      if (!pendingCloseEvents.has(event)) return
      pendingCloseEvents.delete(event)
      effectiveClose()
    }
    el.addEventListener('click', handleCaptureClick, true)
    bubbleHost.addEventListener('click', handleBubbleClick)
    return () => {
      el.removeEventListener('click', handleCaptureClick, true)
      bubbleHost.removeEventListener('click', handleBubbleClick)
    }
  }, [effectiveClose])

  return <div ref={localRef} className="sidebar-plugin-slot" hidden={hidden} />
}

function ViewNavGroup({
  store,
  pinnedEntries = [],
  openSidebarTarget,
  onSelectView,
}: {
  store: SidebarStoreView
  pinnedEntries?: ReadonlyArray<SidebarViewItem>
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onSelectView?: () => void
}) {
  const { locale, t } = useWebLocale()
  const navKeys = useArrowItemNavigation({
    itemSelector: SIDEBAR_NAV_GROUP_ROVING_SELECTOR,
    orientation: 'vertical',
    roving: true,
  })
  const sidebarViewsPref = store.uiPreferences?.sidebarViews
  const viewItems = useMemo(
    () =>
      extractSidebarViews(
        store.groupedUi.sidebarItems,
        store.conversations,
        locale,
        store.groupedUi.screens,
        sidebarViewsPref,
      ),
    [store.groupedUi.sidebarItems, store.groupedUi.screens, store.conversations, locale, sidebarViewsPref],
  )
  const allViewItems = useMemo(
    () => (pinnedEntries.length > 0 ? [...viewItems, ...pinnedEntries] : viewItems),
    [viewItems, pinnedEntries],
  )
  const viewBadges = useSidebarBadges(allViewItems)
  const clientItems = store.groupedUi.sidebarItems.filter(
    (item) => item.spec.client !== undefined && resolveTargetString(item.spec.target ?? '', store.conversations) === null,
  )
  if (viewItems.length === 0 && pinnedEntries.length === 0 && clientItems.length === 0) return null

  const renderViewRow = (view: SidebarViewItem): ReactNode => {
    const presence = resolveSidebarTargetPresence(store, (target) => matchesScreenEntryTarget(target, view.target))
    const badge = viewBadges.get(view.key) ?? null
    const viewLabel = composeSidebarBadgeLabel(view.label, badge)
    const { rowHandlers, buttonHandlers } = makeSidebarTargetRowHandlers(
      (pinned) => {
        onSelectView?.()
        openSidebarTarget(view.target, pinned ? { tabMode: 'pinned' } : undefined)
      },
      () => {
        onSelectView?.()
        store.openTarget(view.target, { split: true })
      },
    )
    return (
      <div key={view.key} className={`nav-item${presenceNavClassSuffix(presence)}`} {...rowHandlers}>
        <button
          type="button"
          className="nav-item-main nav-open"
          title={viewLabel}
          aria-label={viewLabel}
          aria-current={presence.active ? 'page' : undefined}
          {...buttonHandlers}
        >
          <HelmxIcon name={view.icon} size={14} />
          <span className="nav-item-label">{view.label}</span>
        </button>
        <span className="nav-item-meta">
          <SidebarPaneTag paneTag={presence.paneTag} />
          {badge !== null && !badge.dot && badge.count > 0 && (
            <Badge tone={badge.tone === 'error' ? 'err' : badge.tone} className="tabular-nums sidebar-view-badge">
              {sidebarBadgeCountLabel(badge.count)}
            </Badge>
          )}
          {badge !== null && badge.dot && (
            <StatusLight
              tone={SIDEBAR_BADGE_STATUS_TONE[badge.tone]}
              size="sm"
              decorative
              className="sidebar-view-badge-dot"
            />
          )}
          <span className="sidebar-split-action">
            <HoverIconButton
              className="split-toggle-btn sidebar-split-btn"
              tabIndex={-1}
              title={t('shell.sidebar.openInRightSplit')}
              icon="columns"
              onClick={(e) => {
                e.stopPropagation()
                onSelectView?.()
                store.openTarget(view.target, { split: true })
              }}
            />
          </span>
        </span>
      </div>
    )
  }

  return (
    <div
      ref={navKeys.containerRef}
      className="sidebar-group"
      onFocusCapture={navKeys.onFocusCapture}
      onKeyDown={(event) => {
        handleSidebarNavKeys(event)
        navKeys.onKeyDown(event)
      }}
    >
      {clientItems.map((item) => (
        <div key={`client:${item.pluginId}/${item.spec.id}`} className="sidebar-client-item">
          <PluginUiView
            pluginId={item.pluginId}
            spec={item.spec}
            label={t('shell.sidebar.itemLabel', { id: item.spec.id })}
          />
        </div>
      ))}
      <div className="sidebar-views-unpinned">{viewItems.map(renderViewRow)}</div>
      {pinnedEntries.length > 0 && (
        <div className="sidebar-pinned-views-section" data-testid="sidebar-pinned-views-section">
          <div className="sidebar-group-header sidebar-pinned-views-header">
            {t('shell.sidebar.pinnedViewsHeader')}
          </div>
          {pinnedEntries.map(renderViewRow)}
        </div>
      )}
    </div>
  )
}

function RailChangelogButton(): ReactNode {
  const { t } = useWebLocale()
  const { setActiveModal } = useStoreActions()
  const label = t('shell.hubChangelog.entry')
  return (
    <Tooltip content={label} side="right">
      <IconButton
        variant="ghost"
        size="sm"
        className="sidebar-changelog-toggle"
        icon={<HelmxIcon name="file-text" size={16} />}
        aria-label={label}
        onClick={() => setActiveModal({ kind: 'hub-changelog' })}
      />
    </Tooltip>
  )
}

function ActivityRail({
  sseConnected,
  theme,
  themePreference,
  onToggleTheme,
  onToggleSidebarCollapsed,
  sidebarCollapsed,
  drawerMode = false,
  hasActivePluginSidebar = false,
  onExpandSidebar,
  attentionIndicator,
  space,
  suppressQuickEntryActive = false,
  onOpenSpace,
  quickEntries,
  store,
  openSidebarTarget,
  onNavigate,
  onQuickEntrySelect,
}: {
  sseConnected: boolean
  theme: 'dark' | 'light'
  themePreference: 'system' | 'light' | 'dark'
  onToggleTheme: () => void
  onToggleSidebarCollapsed?: () => void
  sidebarCollapsed: boolean
  drawerMode?: boolean
  hasActivePluginSidebar?: boolean
  onExpandSidebar?: () => void
  attentionIndicator: GlobalAttentionIndicator
  space: SidebarSpace | null
  suppressQuickEntryActive?: boolean
  onOpenSpace: (space: SidebarSpace) => void
  quickEntries: SidebarViewItem[]
  store: SidebarStoreView
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onNavigate?: () => void
  onQuickEntrySelect?: () => void
}) {
  const { t } = useWebLocale()
  const railNav = useArrowItemNavigation<HTMLElement>({
    itemSelector: 'button.rail-btn, .activity-rail-footer button',
    orientation: 'vertical',
    roving: true,
  })
  const quickEntryBadges = useSidebarBadges(quickEntries)
  const viewsAttention = useViewsSpaceAttention()
  const attentionSummary = composeAttentionSummary(attentionIndicator, t)
  const hasAttentionSignal = attentionIndicator.totalCount > 0 && attentionIndicator.tone !== null
  const expandWithShortcut = t('shell.sidebar.expandNavWithShortcut', { shortcut: formatModShortcut('B') })
  const themeIcon = themePreference === 'system' ? 'monitor' : themePreference === 'light' ? 'sun' : 'moon'
  const themeTooltip =
    themePreference === 'system'
      ? t('shell.auth.themeSystem', {
          current: t(theme === 'dark' ? 'shell.theme.currentDark' : 'shell.theme.currentLight'),
        })
      : t(themePreference === 'light' ? 'shell.auth.themeLight' : 'shell.auth.themeDark')
  const themeAriaLabel = t(
    themePreference === 'system'
      ? 'shell.theme.system'
      : themePreference === 'light'
        ? 'shell.theme.light'
        : 'shell.theme.dark',
  )

  return (
    <nav
      ref={railNav.containerRef}
      className="activity-rail"
      aria-label={t('shell.sidebar.mainNavigation')}
      onKeyDown={railNav.onKeyDown}
      onFocusCapture={railNav.onFocusCapture}
    >
      <div className="activity-rail-brand" title="Helmx">
        <img src="/favicon.svg" alt="" width="30" height="30" />
        <StatusDot connected={sseConnected} />
      </div>
      <Tooltip content={expandWithShortcut} side="right">
        <button
          type="button"
          className="rail-btn desktop-sidebar-expand-btn"
          aria-label={t('shell.sidebar.expandNav')}
          onClick={() => onToggleSidebarCollapsed?.()}
        >
          <HelmxIcon name="chevron-right" size={16} />
        </button>
      </Tooltip>
      <div className="activity-rail-spaces">
        {(Object.keys(SPACE_META) as SidebarSpace[]).map((key) => {
          const baseSpaceLabel = t(SPACE_META[key].labelKey)
          const spaceActive = space === key
          const spaceTone =
            key === 'conversations'
              ? hasAttentionSignal
                ? attentionIndicator.tone
                : null
              : key === 'views'
                ? viewsAttention.tone
                : null
          const spaceSummary =
            key === 'conversations'
              ? attentionSummary
              : key === 'views'
                ? viewsAttention.summary
                : ''
          const spaceCatalogHidden = !spaceActive || (key === 'views' && hasActivePluginSidebar)
          const showBadgeAlways = spaceTone !== null && spaceCatalogHidden
          const showBadgeCollapsedOnly = spaceTone !== null && !spaceCatalogHidden && sidebarCollapsed
          const showSpaceBadge = showBadgeAlways || showBadgeCollapsedOnly
          const spaceLabel =
            showSpaceBadge && spaceSummary !== '' ? `${baseSpaceLabel} · ${spaceSummary}` : baseSpaceLabel
          return (
            <Tooltip content={spaceLabel} side="right" key={key}>
              <button
                type="button"
                className={`rail-btn rail-space-btn${spaceActive ? ' rail-btn-active' : ''}`}
                aria-label={spaceLabel}
                aria-current={spaceActive ? 'page' : undefined}
                onClick={() => onOpenSpace(key)}
              >
                <HelmxIcon name={SPACE_META[key].icon} size={16} />
                {showSpaceBadge && spaceTone !== null && (
                  <StatusLight
                    tone={spaceTone}
                    size="sm"
                    decorative
                    className={`rail-space-dot${showBadgeCollapsedOnly ? ' rail-space-dot-collapsed-only' : ''}`}
                  />
                )}
              </button>
            </Tooltip>
          )
        })}
      </div>
      {quickEntries.length > 0 && (
        <div className="activity-rail-quick">
          {quickEntries.map((entry) => {
            const matchesCurrent = matchesScreenEntryTarget(store.primaryTarget, entry.target)
            const matchesSplit =
              store.rightOpen &&
              store.rightTarget !== null &&
              matchesScreenEntryTarget(store.rightTarget, entry.target)
            const entryActive = !suppressQuickEntryActive && matchesCurrent
            const entryKey = targetToWorkspaceTabKey(entry.target, store.groupedUi.screens)
            const isMultiDocEntry = isMultiDocBaseTabKey(entryKey, store.groupedUi.screens)
            // In mobile drawer mode, switching from another space into a multi-doc quickEntry
            // (which hosts its own `<Screen sidebar>` item list, e.g. Terminals/Notes) keeps the
            // drawer open just like the 3 base spaces so the user can pick a concrete item directly.
            const keepDrawerOpenOnSwitch = drawerMode && isMultiDocEntry
            const badge = quickEntryBadges.get(entry.key) ?? null
            const entryLabel = composeSidebarBadgeLabel(entry.label, badge)
            const entryTooltip = t('shell.sidebar.quickEntrySplitHint', { label: entryLabel })
            const openPinnedEntry = () => {
              onQuickEntrySelect?.()
              openSidebarTarget(matchesCurrent ? store.primaryTarget : entry.target, { tabMode: 'pinned' })
              if (!keepDrawerOpenOnSwitch) onNavigate?.()
            }
            const openSplitEntry = () => {
              store.openTarget(entry.target, { split: true })
              onNavigate?.()
            }
            return (
              <Tooltip content={entryTooltip} side="right" key={entry.key}>
                <button
                  type="button"
                  className={`rail-btn rail-quick-btn${entryActive ? ' rail-btn-active' : ''}${!entryActive && matchesSplit ? ' rail-btn-split' : ''}`}
                  aria-label={entryLabel}
                  aria-current={entryActive ? 'page' : undefined}
                  onClick={(e) => {
                    if (isSplitOpenClickEvent(e)) {
                      e.preventDefault()
                      openSplitEntry()
                      return
                    }
                    const pinned = isPinnedOpenClickEvent(e)
                    if (pinned) e.preventDefault()
                    if (matchesCurrent && suppressQuickEntryActive && !pinned) {
                      onQuickEntrySelect?.()
                      return
                    }
                    if (entryActive && !pinned) {
                      if (sidebarCollapsed && !drawerMode) {
                        if (hasActivePluginSidebar) onExpandSidebar?.()
                        return
                      }
                      if (
                        isMultiDocEntry &&
                        !isSameResolvedTarget(store.primaryTarget, entry.target)
                      ) {
                        onQuickEntrySelect?.()
                        store.openTarget(entry.target, { history: 'push' })
                        onNavigate?.()
                      }
                      return
                    }
                    onQuickEntrySelect?.()
                    openSidebarTarget(
                      pinned && entryActive ? store.primaryTarget : entry.target,
                      pinned ? { tabMode: 'pinned' } : undefined,
                    )
                    if (!keepDrawerOpenOnSwitch) onNavigate?.()
                  }}
                  onKeyDown={(e) => {
                    if (!isModEnter(e)) return
                    e.preventDefault()
                    e.stopPropagation()
                    openSplitEntry()
                  }}
                  onDoubleClick={openPinnedEntry}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault()
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault()
                      openPinnedEntry()
                    }
                  }}
                >
                  <HelmxIcon name={entry.icon} size={16} />
                  {badge !== null && (
                    <StatusLight
                      tone={SIDEBAR_BADGE_STATUS_TONE[badge.tone]}
                      size="sm"
                      decorative
                      className="rail-quick-dot"
                    />
                  )}
                </button>
              </Tooltip>
            )
          })}
        </div>
      )}
      <div className="activity-rail-footer">
        <AppearanceMenuButton tooltipSide="right" menuSide="right" menuAlign="end" />
        <LocaleMenuButton tooltipSide="right" menuSide="right" menuAlign="end" />
        <Tooltip content={themeTooltip} side="right">
          <IconButton
            variant="ghost"
            size="sm"
            className="sidebar-theme-toggle"
            icon={<HelmxIcon name={themeIcon} size={16} />}
            aria-label={themeAriaLabel}
            onClick={onToggleTheme}
          />
        </Tooltip>
        <RailChangelogButton />
      </div>
    </nav>
  )
}

function SettingsNavGroup({
  store,
  openSidebarTarget,
  onNavigate,
}: {
  store: SidebarStoreView
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onNavigate?: () => void
}) {
  const { t } = useWebLocale()
  const navKeys = useArrowItemNavigation({
    itemSelector: SIDEBAR_NAV_GROUP_ROVING_SELECTOR,
    orientation: 'vertical',
    roving: true,
  })
  return (
    <div
      ref={navKeys.containerRef}
      className="sidebar-group settings-nav"
      onFocusCapture={navKeys.onFocusCapture}
      onKeyDown={navKeys.onKeyDown}
    >
      {CENTER_TARGETS.map((key) => {
        const presence = resolveSidebarTargetPresence(store, (target) => target.kind === key)
        const { rowHandlers, buttonHandlers } = makeSidebarTargetRowHandlers(
          (pinned) => {
            openSidebarTarget({ kind: key }, pinned ? { tabMode: 'pinned' } : undefined)
            onNavigate?.()
          },
          () => {
            store.openTarget({ kind: key }, { split: true })
            onNavigate?.()
          },
        )
        return (
          <div key={key} className={`nav-item settings-nav-item${presenceNavClassSuffix(presence)}`} {...rowHandlers}>
            <button
              type="button"
              className="nav-item-main nav-open"
              aria-current={presence.active ? 'page' : undefined}
              {...buttonHandlers}
            >
              <HelmxIcon name={CENTER_META[key].icon} size={14} />
              <span className="nav-item-label">{t(CENTER_META[key].labelKey)}</span>
            </button>
            <span className="nav-item-meta">
              <SidebarPaneTag paneTag={presence.paneTag} />
              <span className="sidebar-split-action">
                <HoverIconButton
                  className="split-toggle-btn sidebar-split-btn"
                  tabIndex={-1}
                  title={t('shell.sidebar.openInRightSplit')}
                  icon="columns"
                  onClick={(e) => {
                    e.stopPropagation()
                    store.openTarget({ kind: key }, { split: true })
                    onNavigate?.()
                  }}
                />
              </span>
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
  /** Persistent toast portal host reparented into the open mobile drawer dialog so toasts stay inside its Radix FocusScope and aria-hidden subtree. */
  toastPortalHost?: HTMLElement | null
  onCloseAutoFocus?: (event: Event) => void
  onContainerTabKeyDown?: (event: React.KeyboardEvent<HTMLElement>) => void
  onResizingChange?: (resizing: boolean) => void
}

export function Sidebar({
  onClose,
  onNavigateClose,
  id,
  drawerMode = false,
  drawerOpen = false,
  sidebarRef,
  portalContainer,
  toastPortalHost,
  onCloseAutoFocus,
  onContainerTabKeyDown,
  onResizingChange,
}: SidebarProps = {}) {
  const externalStore = useHelmxExternalStore()
  const { sseConnected } = useAuthConnection()
  const { theme, themePreference, locale, quietNotifyEnabled } = useThemePreferencesState()
  const uiPreferences = useUiPreferences()
  const sidebarViewsPref = uiPreferences.sidebarViews
  const { primaryTarget, rightTarget, rightOpen, focusedPanel } = useLocationTargets()
  const focusMode = useFocusMode()
  const sidebarCollapsed = useSidebarCollapsed()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const conversations = useConversations()
  const { profiles } = useProfilesSlice()
  const {
    openTarget,
    pushNotice,
    openSpace,
    setQuietNotify,
    updateSidebarViewsPreference,
    resetSidebarViewsPreference,
    setActiveModal,
    setSidebarCollapsed,
    toggleSidebarCollapsed,
    toggleTheme,
  } = useStoreActions()
  const { t } = useWebLocale()

  const openSidebarTarget = useCallback(
    (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => {
      openTarget(resolveSidebarTabTarget(target, externalStore?.getWorkspaceTabs(), groupedUi.screens), opts)
    },
    [externalStore, groupedUi.screens, openTarget],
  )

  const sidebarStore = useMemo<SidebarStoreView>(
    () => ({
      primaryTarget,
      rightTarget,
      rightOpen,
      focusedPanel,
      conversations,
      profiles,
      plugins,
      groupedUi,
      locale,
      openTarget,
      pushNotice,
      uiPreferences,
    }),
    [
      primaryTarget,
      rightTarget,
      rightOpen,
      focusedPanel,
      conversations,
      profiles,
      plugins,
      groupedUi,
      locale,
      openTarget,
      pushNotice,
      uiPreferences,
    ],
  )

  const canonicalScreenEntries = useMemo<CanonicalSidebarScreenEntry[]>(
    () =>
      buildCanonicalScreenSidebarEntries({
        sidebarItems: groupedUi.sidebarItems,
        screens: groupedUi.screens,
        conversations,
        locale,
        plugins,
      }),
    [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, plugins],
  )
  const partitionedViews = useMemo(
    () => partitionSidebarViewEntries(canonicalScreenEntries, sidebarViewsPref),
    [canonicalScreenEntries, sidebarViewsPref],
  )
  const railQuickEntries = useMemo<SidebarViewItem[]>(
    () =>
      partitionedViews.pinned.map((entry) => ({
        key: entry.key,
        pluginId: entry.pluginId,
        label: entry.label,
        icon: entry.icon,
        order: entry.order,
        target: entry.target,
        ...(entry.badge !== undefined ? { badge: entry.badge } : {}),
      })),
    [partitionedViews.pinned],
  )
  const activeQuickEntry = useMemo(
    () => railQuickEntries.find((entry) => matchesScreenEntryTarget(primaryTarget, entry.target)) ?? null,
    [railQuickEntries, primaryTarget],
  )
  const isQuickEntrySpace = activeQuickEntry !== null
  const baseSpace: SidebarSpace | null = isQuickEntrySpace ? null : spaceForTarget(primaryTarget)
  const { indicator: attentionIndicator, background, viewedConversationIds } = useGlobalAttention()
  const sidebarSlotCtx = useScreenSidebarSlot()
  const sidebarClaim = sidebarSlotCtx?.claim ?? null
  const [showViewsCatalog, setShowViewsCatalog] = useState(false)
  const [viewsPanelOverride, setViewsPanelOverride] = useState(false)
  const [managingViews, setManagingViews] = useState(false)

  useEffect(() => {
    setShowViewsCatalog(false)
    setViewsPanelOverride(false)
    setManagingViews(false)
  }, [primaryTarget])
  useEffect(() => {
    if (sidebarClaim === null) setShowViewsCatalog(false)
  }, [sidebarClaim])

  const effectiveViewsOverride = viewsPanelOverride || managingViews
  const space: SidebarSpace | null = effectiveViewsOverride ? 'views' : baseSpace
  const pluginSidebarActive =
    !effectiveViewsOverride &&
    sidebarClaim !== null &&
    (isQuickEntrySpace || (baseSpace === 'views' && !showViewsCatalog))
  const showBackToViewsBtn = !effectiveViewsOverride && baseSpace === 'views' && pluginSidebarActive
  const hideDesktopContext = !drawerMode && !effectiveViewsOverride && isQuickEntrySpace && sidebarClaim === null

  const [viewportWidth, setViewportWidth] = useState<number | null>(() =>
    typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : null,
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleResize = () => {
      setViewportWidth(Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : null)
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  const [persistedSidebarWidth, setPersistedSidebarWidth] = usePersistedState<number>(
    SIDEBAR_WIDTH_STATE_KEY,
    DEFAULT_SIDEBAR_WIDTH,
    {
      tier: 'local',
      parse: parsePersistedSidebarWidth,
    },
  )
  const [dragSidebarWidth, setDragSidebarWidth] = useState<number | null>(null)
  const [resizingSidebar, setResizingSidebar] = useState(false)

  const canResizeSidebar = resolveSidebarResizeActive({
    drawerMode,
    sidebarCollapsed,
    railOnly: hideDesktopContext,
  })
  const maxSidebarWidth = computeSidebarMaxWidth(viewportWidth)
  const effectiveSidebarWidth = clampSidebarWidth(dragSidebarWidth ?? persistedSidebarWidth, viewportWidth)

  const handleCommitSidebarWidth = useCallback(
    (nextWidth: number) => {
      const clamped = clampSidebarWidth(nextWidth)
      setDragSidebarWidth(null)
      setPersistedSidebarWidth(clamped)
    },
    [setPersistedSidebarWidth],
  )
  const handleCancelSidebarDrag = useCallback(() => {
    setDragSidebarWidth(null)
  }, [])

  useEffect(() => {
    if (!canResizeSidebar) {
      setDragSidebarWidth(null)
      setResizingSidebar(false)
    }
  }, [canResizeSidebar])

  useEffect(() => {
    onResizingChange?.(canResizeSidebar && resizingSidebar)
    return () => {
      onResizingChange?.(false)
    }
  }, [canResizeSidebar, resizingSidebar, onResizingChange])

  const quietNotifyTooltip = !quietNotifyEnabled
    ? t('shell.quietNotify.off')
    : readBrowserNotificationPermission() !== 'granted'
      ? t('shell.quietNotify.denied')
      : t('shell.quietNotify.on')
  const collapseWithShortcut = t('shell.sidebar.collapseNavWithShortcut', { shortcut: formatModShortcut('B') })
  const commandPaletteLabel = t('shell.sidebar.openCommandPalette', { shortcut: formatModShortcut('K') })
  const spaceHeaderLabel =
    !effectiveViewsOverride && activeQuickEntry !== null
      ? activeQuickEntry.label
      : t(SPACE_META[space ?? 'settings'].headerKey)
  const headerIconName =
    !effectiveViewsOverride && activeQuickEntry !== null
      ? activeQuickEntry.icon
      : SPACE_META[space ?? 'settings'].icon

  const internalSidebarRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (focusMode || (drawerMode && !drawerOpen)) return
    const root = internalSidebarRef.current
    if (!root) return
    const scrollActive = (selector: string) => {
      const container = root.querySelector(selector)
      const active = container?.querySelector<HTMLElement>('[aria-current="page"]')
      active?.scrollIntoView?.({ block: 'nearest' })
    }
    scrollActive('.activity-rail')
    if (space !== 'conversations') {
      scrollActive('.sidebar-scroll')
    }
  }, [drawerMode, drawerOpen, focusMode, primaryTarget, space])
  const assignSidebarRef = useCallback(
    (node: HTMLElement | null) => {
      internalSidebarRef.current = node
      if (sidebarRef !== undefined) (sidebarRef as MutableRefObject<HTMLElement | null>).current = node
    },
    [sidebarRef],
  )
  // Attach/detach the single persistent ToastOverlay host directly from the modal drawer's ref
  // callback so reparenting happens on the exact layout commit when Radix DialogPortal mounts
  // <aside> (before DialogContentModal's passive hideOthers effect) and returns to portalContainer
  // before the closing <aside> is removed, with zero ToastOverlay remount.
  const assignMobileDrawerRef = useCallback(
    (node: HTMLElement | null) => {
      assignSidebarRef(node)
      if (toastPortalHost == null) return
      if (node !== null) {
        if (toastPortalHost.parentElement !== node) {
          node.appendChild(toastPortalHost)
        }
      } else if (portalContainer != null && portalContainer.isConnected) {
        if (toastPortalHost.parentElement !== portalContainer) {
          portalContainer.appendChild(toastPortalHost)
        }
      }
    },
    [assignSidebarRef, toastPortalHost, portalContainer],
  )
  const handleNavigate = onNavigateClose ?? onClose
  const registerClose = sidebarSlotCtx?.registerCloseMobileSidebar
  useEffect(() => {
    if (registerClose === undefined || handleNavigate === undefined) return
    registerClose(handleNavigate)
    return () => registerClose(null)
  }, [registerClose, handleNavigate])

  const allViewsLabel = t('shell.sidebar.allViews')
  const headerTitleText = pluginSidebarActive ? (sidebarClaim.title ?? spaceHeaderLabel) : spaceHeaderLabel
  const isModalDrawerOpen = drawerMode && drawerOpen

  const sidebarContent = (
    <>
      <ActivityRail
        sseConnected={sseConnected}
        theme={theme}
        themePreference={themePreference}
        onToggleTheme={toggleTheme}
        onToggleSidebarCollapsed={toggleSidebarCollapsed}
        sidebarCollapsed={sidebarCollapsed}
        drawerMode={drawerMode}
        hasActivePluginSidebar={pluginSidebarActive}
        onExpandSidebar={() => setSidebarCollapsed(false)}
        attentionIndicator={attentionIndicator}
        space={space}
        suppressQuickEntryActive={effectiveViewsOverride}
        onOpenSpace={(nextSpace) => {
          if (nextSpace === 'views') {
            const hasUnpinnedViews = partitionedViews.unpinned.length > 0
            if (effectiveViewsOverride) {
              if (sidebarCollapsed && !drawerMode) {
                setSidebarCollapsed(false)
                return
              }
              setManagingViews(false)
              setViewsPanelOverride(false)
              if (hasUnpinnedViews && baseSpace !== 'views') {
                openSpace('views')
              }
              return
            }
            if (!hasUnpinnedViews && canonicalScreenEntries.length > 0) {
              if (sidebarCollapsed && !drawerMode) setSidebarCollapsed(false)
              setViewsPanelOverride(true)
              setManagingViews(true)
              return
            }
            if (baseSpace === 'views') {
              if (sidebarClaim !== null) {
                if (sidebarCollapsed && !drawerMode) {
                  setSidebarCollapsed(false)
                  setShowViewsCatalog(true)
                } else {
                  setShowViewsCatalog((prev) => !prev)
                }
              } else if (sidebarCollapsed && !drawerMode) {
                setSidebarCollapsed(false)
              }
              return
            }
            openSpace('views')
            return
          }
          setManagingViews(false)
          setViewsPanelOverride(false)
          if (nextSpace === baseSpace) {
            if (sidebarCollapsed && !drawerMode) {
              setSidebarCollapsed(false)
            }
            return
          }
          openSpace(nextSpace)
        }}
        quickEntries={railQuickEntries}
        store={sidebarStore}
        openSidebarTarget={openSidebarTarget}
        onNavigate={handleNavigate}
        onQuickEntrySelect={() => {
          setShowViewsCatalog(false)
          setViewsPanelOverride(false)
          setManagingViews(false)
        }}
      />
      <div className="sidebar-context">
        <div className="sidebar-header">
          <div className="sidebar-context-title">
            {showBackToViewsBtn ? (
              <Tooltip content={allViewsLabel} side="bottom">
                <IconButton
                  variant="ghost"
                  size="sm"
                  className="sidebar-back-to-views-btn"
                  icon="arrow-left"
                  aria-label={allViewsLabel}
                  onClick={() => setShowViewsCatalog(true)}
                />
              </Tooltip>
            ) : (
              <HelmxIcon name={headerIconName} size={14} />
            )}
            <span>{headerTitleText}</span>
          </div>
          <div className="sidebar-header-actions">
            {space === 'views' && !pluginSidebarActive && !managingViews && canonicalScreenEntries.length > 0 && (
              <Tooltip content={t('shell.sidebar.viewsManageOpen')} side="bottom">
                <IconButton
                  variant="ghost"
                  size="sm"
                  className="sidebar-views-manage-btn"
                  icon="pin"
                  aria-label={t('shell.sidebar.viewsManageOpen')}
                  onClick={() => setManagingViews(true)}
                />
              </Tooltip>
            )}
            <Tooltip content={quietNotifyTooltip} side="bottom">
              <IconButton
                variant="ghost"
                size="sm"
                icon={quietNotifyEnabled && readBrowserNotificationPermission() === 'granted' ? 'bell' : 'bell-off'}
                aria-label={quietNotifyTooltip}
                active={quietNotifyEnabled}
                onClick={() => void setQuietNotify(!quietNotifyEnabled)}
              />
            </Tooltip>
            <Tooltip content={commandPaletteLabel} side="bottom">
              <IconButton
                variant="ghost"
                size="sm"
                icon="search"
                aria-label={commandPaletteLabel}
                onClick={() => setActiveModal({ kind: 'command-palette' })}
              />
            </Tooltip>
            <Tooltip content={collapseWithShortcut} side="bottom">
              <IconButton
                variant="ghost"
                size="sm"
                className="desktop-sidebar-collapse-btn"
                icon="chevron-left"
                aria-label={t('shell.sidebar.collapseNav')}
                onClick={() => toggleSidebarCollapsed?.()}
              />
            </Tooltip>
            {onClose && (
              <IconButton
                variant="ghost"
                size="sm"
                className="mobile-sidebar-close"
                icon={<HelmxIcon name="x" size={14} />}
                label={t('shell.nav.closeNav')}
                onClick={onClose}
              />
            )}
          </div>
        </div>

        <div className="sidebar-scroll">
          {space === 'conversations' ? (
            <SidebarConversationList
              store={sidebarStore}
              background={background}
              viewedConversationIds={viewedConversationIds}
              onNavigate={handleNavigate}
            />
          ) : space === 'views' ? (
            pluginSidebarActive ? null : managingViews ? (
              <SidebarViewsManager
                entries={canonicalScreenEntries}
                preference={sidebarViewsPref}
                onChangePreference={updateSidebarViewsPreference}
                onResetPreference={resetSidebarViewsPreference}
                onDone={() => {
                  setManagingViews(false)
                  setViewsPanelOverride(false)
                }}
              />
            ) : (
              <ViewNavGroup
                store={sidebarStore}
                pinnedEntries={railQuickEntries}
                openSidebarTarget={openSidebarTarget}
                onSelectView={() => setShowViewsCatalog(false)}
              />
            )
          ) : space === 'settings' ? (
            <SettingsNavGroup
              store={sidebarStore}
              openSidebarTarget={openSidebarTarget}
              onNavigate={handleNavigate}
            />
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
          style={
            canResizeSidebar
              ? ({ '--helmx-sidebar-width': `${effectiveSidebarWidth}px` } as CSSProperties)
              : undefined
          }
          data-resizing={canResizeSidebar && resizingSidebar ? 'true' : undefined}
          data-helmx-region="sidebar"
          aria-hidden={focusMode || undefined}
          inert={focusMode || undefined}
        >
          {sidebarContent}
        </aside>
        {canResizeSidebar ? (
          <SidebarResizeHandle
            width={effectiveSidebarWidth}
            minWidth={MIN_SIDEBAR_WIDTH}
            maxWidth={maxSidebarWidth}
            onChange={setDragSidebarWidth}
            onCommit={handleCommitSidebarWidth}
            onCancel={handleCancelSidebarDrag}
            onDraggingChange={setResizingSidebar}
          />
        ) : null}
      </>
    )
  }

  return (
    <>
      <Dialog open={isModalDrawerOpen} onOpenChange={(nextOpen) => { if (!nextOpen) onClose?.() }}>
        <DialogPortal container={portalContainer ?? undefined}>
          <DialogOverlay className="sidebar-backdrop" />
          <DialogContent
            asChild
            className="helmx-sidebar"
            aria-modal={true}
            aria-label={t('shell.sidebar.mainNavigation')}
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              internalSidebarRef.current?.focus({ preventScroll: true })
            }}
            onCloseAutoFocus={(event) => onCloseAutoFocus?.(event)}
            onEscapeKeyDown={(event) => {
              if (event.defaultPrevented) return
              const eventTargetToast =
                event.target instanceof Element
                  ? event.target.closest<HTMLElement>('[data-helmx-toast-overlay] .toast-item')
                  : null
              const activeElementToast =
                document.activeElement instanceof Element
                  ? document.activeElement.closest<HTMLElement>('[data-helmx-toast-overlay] .toast-item')
                  : null
              const toastItem = eventTargetToast ?? activeElementToast
              if (toastItem !== null) {
                // Radix DismissableLayer captures Escape on document before ToastOverlay's bubble handler;
                // dismiss the focused toast first (keeping the drawer open) and return focus to the drawer.
                event.preventDefault()
                const closeBtn = toastItem.querySelector<HTMLButtonElement>('.toast-close-btn:not(:disabled)')
                if (closeBtn !== null) {
                  closeBtn.click()
                  internalSidebarRef.current?.focus({ preventScroll: true })
                }
                return
              }
              event.preventDefault()
              onClose?.()
            }}
            onKeyDown={(event) => onContainerTabKeyDown?.(event)}
          >
            <aside id={id} ref={assignMobileDrawerRef} className="helmx-sidebar" data-helmx-region="sidebar">
              <DialogTitle className="helmx-sr-only">{t('shell.sidebar.mainNavigation')}</DialogTitle>
              {sidebarContent}
            </aside>
          </DialogContent>
        </DialogPortal>
      </Dialog>
      {!isModalDrawerOpen && (
        <aside id={id} className="helmx-sidebar" aria-hidden="true" inert>
          {sidebarContent}
        </aside>
      )}
    </>
  )
}
